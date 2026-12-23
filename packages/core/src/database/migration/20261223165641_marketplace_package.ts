import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223165641_marketplace_package",
  statements: [
    `
        CREATE TABLE \`marketplace_package\` (
          \`hash\` text PRIMARY KEY,
          \`plugin_id\` text NOT NULL,
          \`version\` text NOT NULL,
          \`publisher_id\` text NOT NULL,
          \`publisher_name\` text NOT NULL,
          \`key_id\` text NOT NULL,
          \`public_key\` text,
          \`signature\` text NOT NULL,
          \`manifest\` text NOT NULL,
          \`size\` integer NOT NULL,
          \`channel\` text DEFAULT 'stable' NOT NULL,
          \`status\` text DEFAULT 'published' NOT NULL,
          \`notes\` text,
          \`time_withdrawn\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `CREATE UNIQUE INDEX \`marketplace_package_version_idx\` ON \`marketplace_package\` (\`plugin_id\`,\`version\`);`,
    `CREATE INDEX \`marketplace_package_plugin_idx\` ON \`marketplace_package\` (\`plugin_id\`);`,
  ],
}

export default migration
