import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261223080922_curvy_joshua_kane",
  statements: [
    `
        CREATE TABLE \`marketplace_audit\` (
          \`id\` text PRIMARY KEY,
          \`plugin_id\` text NOT NULL,
          \`action\` text NOT NULL,
          \`detail\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`marketplace_category\` (
          \`id\` text PRIMARY KEY,
          \`name\` text NOT NULL,
          \`description\` text,
          \`position\` integer DEFAULT 0 NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`marketplace_installed\` (
          \`id\` text PRIMARY KEY,
          \`version\` text NOT NULL,
          \`name\` text NOT NULL,
          \`publisher_id\` text NOT NULL,
          \`publisher_name\` text NOT NULL,
          \`state\` text NOT NULL,
          \`error\` text,
          \`permissions\` text NOT NULL,
          \`manifest\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`marketplace_permission\` (
          \`plugin_id\` text NOT NULL,
          \`permission\` text NOT NULL,
          \`version\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`marketplace_permission_pk\` PRIMARY KEY(\`plugin_id\`, \`permission\`)
        );
      `,
    `
        CREATE TABLE \`marketplace_plugin\` (
          \`id\` text PRIMARY KEY,
          \`name\` text NOT NULL,
          \`description\` text NOT NULL,
          \`category\` text NOT NULL,
          \`publisher_id\` text NOT NULL,
          \`publisher_name\` text NOT NULL,
          \`publisher_verified\` integer DEFAULT false NOT NULL,
          \`featured\` integer DEFAULT false NOT NULL,
          \`summary\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`marketplace_version\` (
          \`plugin_id\` text NOT NULL,
          \`version\` text NOT NULL,
          \`info\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`marketplace_version_pk\` PRIMARY KEY(\`plugin_id\`, \`version\`)
        );
      `,
    `CREATE INDEX \`marketplace_audit_plugin_idx\` ON \`marketplace_audit\` (\`plugin_id\`);`,
    `CREATE INDEX \`marketplace_plugin_category_idx\` ON \`marketplace_plugin\` (\`category\`);`,
  ],
}

export default migration
