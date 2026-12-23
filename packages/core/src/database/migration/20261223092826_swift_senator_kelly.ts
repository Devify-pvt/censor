import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223092826_swift_senator_kelly",
  statements: [
    `
        CREATE TABLE \`marketplace_publisher_key\` (
          \`key_id\` text PRIMARY KEY,
          \`publisher_id\` text NOT NULL,
          \`publisher_name\` text NOT NULL,
          \`public_key\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`status\` text NOT NULL,
          \`source\` text NOT NULL,
          \`time_revoked\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `CREATE INDEX \`marketplace_publisher_key_publisher_idx\` ON \`marketplace_publisher_key\` (\`publisher_id\`);`,
  ],
}

export default migration
