import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223143628_marketplace_lifecycle",
  statements: [
    `ALTER TABLE \`marketplace_installed\` ADD \`active\` integer DEFAULT false NOT NULL;`,
    `ALTER TABLE \`marketplace_installed\` ADD \`key_id\` text;`,
    `ALTER TABLE \`marketplace_installed\` ADD \`operation\` text;`,
    `ALTER TABLE \`marketplace_installed\` ADD \`operation_from\` text;`,
    `ALTER TABLE \`marketplace_installed\` ADD \`operation_target\` text;`,
  ],
}

export default migration
