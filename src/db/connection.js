const knexFactory = require('knex');
const logger = require('../utils/logger');

// Swap DB engines by changing DB_CLIENT + DATABASE_URL — no other code changes required.
const client = process.env.DB_CLIENT || 'pg';

const db = knexFactory({
  client,
  connection: client === 'sqlite3'
    ? { filename: process.env.DATABASE_URL || './data.sqlite3' }
    : {
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.DATABASE_URL?.includes('.railway.internal') ? false : { rejectUnauthorized: false },
      },
  useNullAsDefault: client === 'sqlite3',
  // min: 1 keeps one connection alive between bursts of activity — with min: 0,
  // every request after a quiet gap had to pay a full fresh TCP+TLS+auth handshake
  // to Neon on top of the query's own round-trip, which was part of what made the
  // bot feel slow after idle periods. The cost is one small idle connection instead
  // of zero; negligible next to the fixed 0.25 CU compute this project already runs.
  pool: { min: client === 'sqlite3' ? 0 : 1, max: 10 },
});

async function initDb() {
  if (!(await db.schema.hasTable('creators'))) {
    await db.schema.createTable('creators', (t) => {
      t.increments('id').primary();
      t.string('discord_user_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      // ACTIVE | ON_BREAK | STEPPED_DOWN — break/step-down flows land in a later phase,
      // the column exists now so no migration is needed when that phase ships.
      t.string('status', 20).notNullable().defaultTo('ACTIVE');
      t.text('bio');
      t.string('thread_id', 20); // personal space, created on Creator role grant
      t.string('default_content_type', 10).notNullable().defaultTo('SFW'); // used for native posts, which skip the type/requests picker
      t.boolean('requests_open').notNullable().defaultTo(true);
      // Shown to anyone requesting from this creator — deliberately plaintext,
      // since it's meant to be displayed, unlike request text below.
      t.text('boundaries');
      t.timestamp('break_return_at');
      t.string('step_down_mode', 10); // ARCHIVE | DELETE
      t.timestamp('applied_at');
      t.timestamp('approved_at');
      t.unique(['discord_user_id', 'guild_id']);
    });
  }

  if (!(await db.schema.hasTable('posts'))) {
    await db.schema.createTable('posts', (t) => {
      t.increments('id').primary();
      t.integer('creator_id').unsigned().notNullable().references('id').inTable('creators').onDelete('CASCADE');
      t.string('guild_id', 20).notNullable();
      // Nullable — a text-only post has no media_url at all (caption carries the
      // content). A post must have at least one of media_url/caption; enforced in
      // application code (postRepository.createPost), not a DB constraint, same as
      // the rest of this schema's validation style.
      t.string('media_url', 500);
      t.string('content_type', 10).notNullable(); // SFW | NSFW
      t.boolean('requests_open').notNullable().defaultTo(true);
      t.text('caption');
      // media_url stays the primary/first item (used by Profile pagination,
      // requests, etc. — nothing else needed to change). Extra attachments from
      // a single multi-image post go here as a JSON-stringified array of URLs,
      // same "plain text column, parse in JS" reasoning as request_text_enc —
      // consistent behavior across pg/mysql2/sqlite3 without depending on
      // driver-specific JSON column handling.
      t.text('extra_media_urls');
      t.string('feed_message_id', 20);
      // Legacy — appreciation moved to a real Discord reaction on the Feed message
      // (feedCard.publishPost), since a custom button has no way to show who
      // reacted the way a native reaction does. Column and post_likes below are
      // left in place rather than dropped (no destructive schema changes without
      // asking), just no longer written to.
      t.integer('like_count').unsigned().notNullable().defaultTo(0);
      t.timestamp('posted_at').notNullable().defaultTo(db.fn.now());
    });
  }

  // intro_posted_at was added after the creators table already existed in production —
  // same reasoning and same ALTER-if-missing pattern as extra_media_urls below.
  if (!(await db.schema.hasColumn('creators', 'intro_posted_at'))) {
    await db.schema.alterTable('creators', (t) => {
      t.timestamp('intro_posted_at');
    });
  }

  // forum_post_id — the member-facing creator directory's Discord Forum post for
  // this creator (see forumDirectory.js). Same after-the-fact ALTER story.
  if (!(await db.schema.hasColumn('creators', 'forum_post_id'))) {
    await db.schema.alterTable('creators', (t) => {
      t.string('forum_post_id', 20);
    });
  }

  // Inactivity warning lifecycle (services/inactivity.js): warned_at/archive_at are
  // set when a mod sends the warning and cleared on archive or reactivation;
  // reason/duration hold the creator's reply and stay visible to mods while archived.
  const inactivityColumns = {
    inactivity_warned_at: (t) => t.timestamp('inactivity_warned_at'),
    inactivity_archive_at: (t) => t.timestamp('inactivity_archive_at'),
    inactivity_reason: (t) => t.text('inactivity_reason'),
    inactivity_duration: (t) => t.string('inactivity_duration', 100),
  };
  for (const [column, addColumn] of Object.entries(inactivityColumns)) {
    if (!(await db.schema.hasColumn('creators', column))) {
      await db.schema.alterTable('creators', addColumn);
    }
  }

  // extra_media_urls was added after the posts table already existed in production
  // (Neon) — the createTable block above only runs on a brand-new DB, so this ALTER
  // is what actually gets the column onto the live table. Idempotent: on a fresh DB
  // the column already exists from createTable, so hasColumn is true and this no-ops.
  if (!(await db.schema.hasColumn('posts', 'extra_media_urls'))) {
    await db.schema.alterTable('posts', (t) => {
      t.text('extra_media_urls');
    });
  }

  // media_url started out NOT NULL; text-only posts need it nullable. DROP NOT
  // NULL is idempotent (a harmless no-op if already nullable), so this runs
  // unconditionally rather than needing an information_schema check first.
  await db.schema.alterTable('posts', (t) => {
    t.string('media_url', 500).nullable().alter();
  });

  // forum_mirror_message_id — the message this post was mirrored to inside the
  // creator's own Forum directory thread (forumDirectory.mirrorPost), so deleting
  // the post can clean that copy up too instead of leaving a stale mirror behind.
  if (!(await db.schema.hasColumn('posts', 'forum_mirror_message_id'))) {
    await db.schema.alterTable('posts', (t) => {
      t.string('forum_mirror_message_id', 20);
    });
  }

  if (!(await db.schema.hasTable('post_likes'))) {
    await db.schema.createTable('post_likes', (t) => {
      t.integer('post_id').unsigned().notNullable().references('id').inTable('posts').onDelete('CASCADE');
      t.string('discord_user_id', 20).notNullable();
      t.primary(['post_id', 'discord_user_id']);
    });
  }

  // Message counts in eligibility-tracked channels, going forward only — there is
  // no retroactive backfill from channel history.
  if (!(await db.schema.hasTable('member_activity'))) {
    await db.schema.createTable('member_activity', (t) => {
      t.string('discord_user_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      t.integer('tracked_post_count').unsigned().notNullable().defaultTo(0);
      t.primary(['discord_user_id', 'guild_id']);
    });
  }

  if (!(await db.schema.hasTable('applications'))) {
    await db.schema.createTable('applications', (t) => {
      t.increments('id').primary();
      t.string('discord_user_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      t.string('status', 20).notNullable().defaultTo('PENDING'); // PENDING | APPROVED | DENIED
      t.string('content_comfort', 10); // SFW | NSFW | BOTH
      t.string('committed_frequency', 20);
      t.text('reasoning');
      t.boolean('policy_accepted').notNullable().defaultTo(false);
      t.integer('eligible_post_count');
      t.integer('eligible_tenure_days');
      t.string('mod_message_id', 20);
      t.timestamp('applied_at').notNullable().defaultTo(db.fn.now());
      t.timestamp('decided_at');
      t.string('decided_by', 20);
    });
  }

  // request_text_enc holds a JSON.stringify()'d crypto wrapper ({__enc, v}) — stored
  // as plain text rather than a native JSON column so serialization behaves
  // identically across pg/mysql2/sqlite3 instead of depending on driver-specific
  // JSON handling.
  if (!(await db.schema.hasTable('requests'))) {
    await db.schema.createTable('requests', (t) => {
      t.increments('id').primary();
      t.integer('creator_id').unsigned().notNullable().references('id').inTable('creators').onDelete('CASCADE');
      t.integer('post_id').unsigned().references('id').inTable('posts').onDelete('SET NULL');
      t.string('requester_discord_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      t.text('request_text_enc').notNullable();
      t.timestamp('created_at').notNullable().defaultTo(db.fn.now());
    });
  }

  if (!(await db.schema.hasTable('conduct_reports'))) {
    await db.schema.createTable('conduct_reports', (t) => {
      t.increments('id').primary();
      t.string('reported_discord_id', 20).notNullable();
      t.string('reporter_discord_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      t.integer('request_id').unsigned().references('id').inTable('requests').onDelete('SET NULL');
      // Only populated for native "Report Message" reports, whose content was
      // already publicly visible — request-linked reports decrypt via request_id
      // on demand instead of duplicating the sensitive text here in plaintext.
      t.text('context');
      t.text('reason');
      t.string('status', 20).notNullable().defaultTo('OPEN'); // OPEN | WARNED | RESTRICTED | ESCALATED | DISMISSED
      t.string('mod_message_id', 20);
      t.timestamp('created_at').notNullable().defaultTo(db.fn.now());
      t.timestamp('handled_at');
      t.string('handled_by', 20);
    });
  }

  if (!(await db.schema.hasTable('restricted_members'))) {
    await db.schema.createTable('restricted_members', (t) => {
      t.string('discord_user_id', 20).notNullable();
      t.string('guild_id', 20).notNullable();
      t.timestamp('restricted_at').notNullable().defaultTo(db.fn.now());
      t.string('restricted_by', 20);
      t.primary(['discord_user_id', 'guild_id']);
    });
  }

  // Mod-editable rules, so changing eligibility thresholds or the creator policy
  // never requires touching .env or restarting the bot. Seeded once per guild from
  // the ELIGIBILITY_* env vars (see guildSettingsRepository.js) so the values
  // already configured there aren't lost — after that, this table is the source
  // of truth, editable via /creator-settings.
  if (!(await db.schema.hasTable('guild_settings'))) {
    await db.schema.createTable('guild_settings', (t) => {
      t.string('guild_id', 20).primary();
      t.integer('eligibility_min_posts').unsigned().notNullable();
      t.integer('eligibility_min_tenure_days').unsigned().notNullable();
      t.text('eligibility_tracked_channel_ids').notNullable().defaultTo(''); // comma-separated
      t.text('creator_policy');
      t.timestamp('updated_at').notNullable().defaultTo(db.fn.now());
      t.string('updated_by', 20);
    });
  }

  // Added after guild_settings already existed in production; mod-editable from
  // Program Settings. How long a warned creator has to reply before auto-archive.
  if (!(await db.schema.hasColumn('guild_settings', 'inactivity_grace_days'))) {
    await db.schema.alterTable('guild_settings', (t) => {
      t.integer('inactivity_grace_days').unsigned().notNullable().defaultTo(7);
    });
  }

  // "Inactive after N days without a post": the one threshold behind the roster ⚠️,
  // Warn/Archive Inactive and the automatic warnings. Seeded once from
  // INACTIVITY_FLAG_DAYS for guilds that already have a settings row; after that the
  // mod-editable value is the source of truth.
  if (!(await db.schema.hasColumn('guild_settings', 'inactivity_flag_days'))) {
    await db.schema.alterTable('guild_settings', (t) => {
      t.integer('inactivity_flag_days').unsigned().notNullable().defaultTo(21);
    });
    await db('guild_settings').update({ inactivity_flag_days: Number(process.env.INACTIVITY_FLAG_DAYS || 21) });
  }

  // Automatic warnings are opt-in: switching them on warns everyone who is already
  // inactive at that moment, so it must be a deliberate mod action, not a deploy side effect.
  if (!(await db.schema.hasColumn('guild_settings', 'inactivity_auto_warn'))) {
    await db.schema.alterTable('guild_settings', (t) => {
      t.boolean('inactivity_auto_warn').notNullable().defaultTo(false);
    });
  }

  // One row per suspension event, not columns on creators — a mod lifting a
  // suspension shouldn't erase the record that it happened. Lets the mod panel
  // show both "is this creator currently suspended" (whereNull('lifted_at')) and
  // full history across multiple incidents over time.
  if (!(await db.schema.hasTable('creator_suspensions'))) {
    await db.schema.createTable('creator_suspensions', (t) => {
      t.increments('id').primary();
      t.integer('creator_id').unsigned().notNullable().references('id').inTable('creators').onDelete('CASCADE');
      t.string('guild_id', 20).notNullable();
      t.text('reason').notNullable();
      t.string('suspended_by', 20).notNullable();
      t.timestamp('suspended_at').notNullable().defaultTo(db.fn.now());
      t.string('lifted_by', 20);
      t.timestamp('lifted_at');
    });
  }

  logger.info(`Database tables initialized (client: ${client})`);
}

module.exports = { db, initDb };
