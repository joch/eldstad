alter table channel_members add column dm_closed_through bigint
  check (dm_closed_through >= 0);
