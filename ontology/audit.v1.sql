-- Read-only preflight for the v1 relation rules. No entity content is returned.
with edges as (
  select r.workspace_id, r.from_id, r.type, r.to_id,
         f.type as source_type, t.type as target_type, f.project_id,
         count(*) over (partition by r.workspace_id, r.from_id, r.type) as targets
  from relations r
  join entities f on f.workspace_id = r.workspace_id and f.id = r.from_id
  join entities t on t.workspace_id = r.workspace_id and t.id = r.to_id
)
select workspace_id, from_id, type, to_id
from edges
where not case type
  when 'assigned_to' then source_type = 'task' and target_type = 'person' and targets = 1
  when 'belongs_to' then source_type in ('task', 'document', 'person') and target_type = 'project'
    and project_id is not distinct from to_id and targets = 1
  when 'derived_from' then source_type = 'document' and target_type = 'document'
  when 'mentions' then source_type in ('task', 'document', 'person', 'project')
    and target_type in ('task', 'document', 'person', 'project')
  else false
end;
