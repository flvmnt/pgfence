import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

const SCRIPT_MIGRATIONS = ['*.sql', '*.ts', '*.js'];

/** Where common tools keep their migrations. Git matches `*` across directories. */
const MIGRATION_LAYOUTS: ReadonlyArray<{ directory: string; files: readonly string[] }> = [
  { directory: 'prisma/migrations', files: ['*/migration.sql'] },
  { directory: 'supabase/migrations', files: ['*.sql'] },
  { directory: 'drizzle', files: ['*.sql'] },
  { directory: 'db/migrations', files: SCRIPT_MIGRATIONS },
  { directory: 'src/migrations', files: SCRIPT_MIGRATIONS },
  { directory: 'migrations', files: SCRIPT_MIGRATIONS },
];

const shellQuote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

/** `prefix` is the directory of the project inside the repository: git runs hooks from the root. */
function preCommitHook(patterns: readonly string[], prefix: string): string {
  return `#!/bin/sh
# pgfence pre-commit hook
# Runs pgfence analyze on the migrations in this commit and blocks the ones above --max-risk.
# Change these patterns to match your project layout.
pgfence_staged() {
  git diff --cached --name-only -z --diff-filter=ACMR -- \\
    ${patterns.map(shellQuote).join(' \\\n    ')}
}

if [ -n "$(pgfence_staged | tr '\\0' '\\n')" ]; then
  if ! pgfence_staged | xargs -0 git diff --quiet --; then
    echo "pgfence reads the files on disk, but a staged migration has changes that are not staged."
    echo "Stage them with git add, or undo them, then commit again."
    exit 1
  fi

  if [ -x ${shellQuote(`./${prefix}node_modules/.bin/pgfence`)} ]; then
    pgfence_bin=${shellQuote(`./${prefix}node_modules/.bin/pgfence`)}
  elif [ -x ./node_modules/.bin/pgfence ]; then
    pgfence_bin=./node_modules/.bin/pgfence
  elif command -v pgfence >/dev/null 2>&1; then
    pgfence_bin=pgfence
  else
    echo "pgfence not found. Install it: npm install -D @flvmnt/pgfence"
    exit 1
  fi

  pgfence_staged | xargs -0 "$pgfence_bin" analyze --ci --max-risk medium
  status=$?
  # xargs reports 123 when the command exits 1 to 125 (GNU) and 1 on macOS.
  if [ "$status" -ne 0 ]; then
    echo "pgfence blocked this commit. The report above says what to change."
    echo "To accept a finding, add a comment above the statement: -- pgfence-ignore: <rule-id>"
    exit 1
  fi
fi
`;
}

async function loadPackageVersion(): Promise<string> {
  const packageJsonPath = resolve(__dirname, '../package.json');
  const raw = await readFile(packageJsonPath, 'utf8');
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error(`package.json at ${packageJsonPath} does not contain a valid version`);
  }
  return parsed.version;
}

function prismaGitHubActionWorkflow(packageVersion: string): string {
  return `name: Prisma Migration Safety

on:
  pull_request:
    paths:
      - 'prisma/migrations/**/migration.sql'
  workflow_dispatch:

jobs:
  pgfence:
    runs-on: ubuntu-latest
    steps:
      - name: Check out repository
        uses: actions/checkout@v4

      - name: Check Prisma migration safety
        shell: bash
        run: |
          if [ ! -d prisma/migrations ]; then
            echo "No prisma/migrations directory found."
            exit 0
          fi

          files=()
          while IFS= read -r -d '' file; do
            files+=("$file")
          done < <(find prisma/migrations -path '*/migration.sql' -type f -print0)

          if [ "\${#files[@]}" -eq 0 ]; then
            echo "No Prisma migration files found."
            exit 0
          fi

          npx --yes @flvmnt/pgfence@${packageVersion} analyze --format prisma --ci --max-risk medium "\${files[@]}"
`;
}

async function repositoryLocation(cwd: string): Promise<{ root: string; prefix: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel', '--show-prefix'], { cwd });
    const [root = cwd, prefix = ''] = stdout.split('\n');
    return { root, prefix };
  } catch {
    // Not a repository. Without a .husky folder the hooks lookup below reports that.
    return { root: cwd, prefix: '' };
  }
}

export async function installHooks(): Promise<void> {
  const cwd = process.cwd();
  const { root, prefix } = await repositoryLocation(cwd);
  const huskyPath = [cwd, root].map((directory) => join(directory, '.husky')).find((path) => existsSync(path));

  let targetDir: string;
  let usingHusky = false;

  if (huskyPath) {
    targetDir = huskyPath;
    usingHusky = true;
  } else {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--git-path', 'hooks'], { cwd });
      targetDir = resolve(cwd, stdout.trim());
      if (!targetDir) {
        throw new Error('git did not return a hooks directory');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Neither .husky nor a git hooks directory could be resolved. Are you in a git repository? ${message}`);
    }
  }

  const hookFile = join(targetDir, 'pre-commit');

  let existingContent = '';
  try {
    existingContent = await readFile(hookFile, 'utf8');
  } catch (err: unknown) {
    const error = err as { code?: string };
    if (error.code !== 'ENOENT') throw err;
  }

  if (existingContent.includes('pgfence pre-commit hook') || existingContent.includes('pgfence analyze')) {
    console.log(`✅ pgfence pre-commit hook is already installed in ${targetDir}`);
    return;
  }

  const existingBody = existingContent.replace(/^#![^\n]*\n?/, '');
  const found = MIGRATION_LAYOUTS.filter((layout) => existsSync(join(cwd, layout.directory)));
  const layouts = found.length > 0 ? found : MIGRATION_LAYOUTS.slice(-1);
  const patterns = layouts.flatMap((layout) => layout.files.map((file) => `${prefix}${layout.directory}/${file}`));
  const hook = preCommitHook(patterns, prefix);
  const newContent = existingBody
    ? `${hook}\n# Existing pre-commit hook preserved below\n${existingBody}`
    : hook;

  await mkdir(targetDir, { recursive: true });
  await writeFile(hookFile, newContent);
  await chmod(hookFile, '755');

  console.log(`✅ pgfence pre-commit hook installed successfully in ${targetDir}`);
  if (found.length === 0) {
    console.warn(`⚠️ No migrations folder found, so the hook checks nothing yet. Put your path in pgfence_staged() in ${hookFile}`);
  } else {
    console.log(`It checks staged files that match ${patterns.join(', ')}. To change that, edit pgfence_staged() in ${hookFile}`);
  }
  if (usingHusky) {
    console.log('💡 Note: You are using husky. Ensure husky is installed and enabled.');
  }
}

export async function installPrismaGitHubAction(): Promise<void> {
  const cwd = process.cwd();
  const workflowDir = join(cwd, '.github', 'workflows');
  const workflowFile = join(workflowDir, 'pgfence-prisma.yml');

  if (existsSync(workflowFile)) {
    throw new Error(`${workflowFile} already exists. Remove it first if you want pgfence to recreate it.`);
  }

  await mkdir(workflowDir, { recursive: true });
  await writeFile(workflowFile, prismaGitHubActionWorkflow(await loadPackageVersion()), 'utf8');

  console.log(`✅ pgfence Prisma GitHub Actions workflow written to ${workflowFile}`);
}
