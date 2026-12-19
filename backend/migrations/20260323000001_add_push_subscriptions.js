exports.up = (pgm) => {
  pgm.createTable('push_subscriptions', {
    id:                 { type: 'serial', primaryKey: true },
    user_id:            { type: 'integer', notNull: true, references: 'users(id)', onDelete: 'CASCADE' },
    endpoint:           { type: 'text', notNull: true, unique: true },
    p256dh:             { type: 'text', notNull: true },
    auth:               { type: 'text', notNull: true },
    notify_hour:        { type: 'integer', notNull: true, default: 8 },
    utc_offset_minutes: { type: 'integer', notNull: true, default: 0 },
    last_notified_at:   { type: 'timestamptz' },
    created_at:         { type: 'timestamptz', default: pgm.func('NOW()') },
  });
  pgm.createIndex('push_subscriptions', 'user_id');
};

exports.down = (pgm) => {
  pgm.dropTable('push_subscriptions');
};
