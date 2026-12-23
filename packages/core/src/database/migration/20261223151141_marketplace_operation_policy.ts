import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223151141_marketplace_operation_policy",
  statements: [`ALTER TABLE \`marketplace_installed\` ADD \`operation_credentials\` text;`],
}

export default migration
