exports.up = pgm => {
  pgm.addColumn('users', {
    display_name: { type: 'varchar', notNull: false }
  });

  pgm.createTable('user_roles', {
    user_id: {
      type: 'integer',
      notNull: true,
      references: '"users"',
      onDelete: 'CASCADE',
    },
    role: {
      type: 'varchar',
      notNull: true,
      check: "role IN ('admin', 'beta_tester')",
    },
    granted_at: {
      type: 'timestamptz',
      default: pgm.func('NOW()'),
    },
  });

  pgm.addConstraint('user_roles', 'user_roles_pkey', 'PRIMARY KEY (user_id, role)');
};

exports.down = pgm => {
  pgm.dropTable('user_roles');
  pgm.dropColumn('users', 'display_name');
};
