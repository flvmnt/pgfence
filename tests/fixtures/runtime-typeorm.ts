export class RuntimeMigration1612345678901 {
    public async up(queryRunner: any): Promise<void> {
        const tableName = process.env.TABLE_NAME;
        await queryRunner.query(`ALTER TABLE ${tableName} ADD COLUMN age INT`);
    }

    public async down(queryRunner: any): Promise<void> {
    }
}
