-- Rows created before this migration are legacy draft-document runs.
alter table runs add column workflow_id text not null default 'draft-document',
                 add column workflow_version integer not null default 1,
                 add column workflow_digest text;
