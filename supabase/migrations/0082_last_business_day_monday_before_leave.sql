-- last_business_day (0067) skipped a real working Monday when a person's
-- leave started on a Tuesday.
--
-- After stepping back to the day before the leave (leave_start - 1), 0067
-- reused the weekday rule meant for *today* ("Monday -> Friday", because
-- today's yesterday would be Sunday). But at that point `result` is already
-- the candidate day itself, so a Monday is a valid answer. Found live: Keshav
-- on leave Tue 22 Dec 2026, "Logged yesterday" on Wed 23 Dec showed Fri 18 Dec
-- instead of Mon 21 Dec.
--
-- Only a weekend candidate needs moving: Sunday -> Friday, Saturday -> Friday.
-- Same signature, so get_person_detail and v_standup_tickets pick it up as is.
create or replace function last_business_day(d date, p_person_id uuid default null)
returns date
language plpgsql
stable
as $$
declare
  result date := case extract(dow from d)
    when 0 then d - 2 -- Sunday -> Friday
    when 1 then d - 3 -- Monday -> Friday
    else d - 1
  end;
  leave_start date;
  hops int := 0;
begin
  if p_person_id is null then
    return result;
  end if;

  loop
    hops := hops + 1;
    exit when hops > 60;

    select min(from_date) into leave_start
    from planning_availability
    where person_id = p_person_id
      and result between from_date and to_date;

    exit when leave_start is null;

    result := leave_start - 1;
    result := case extract(dow from result)
      when 0 then result - 2 -- Sunday -> Friday
      when 6 then result - 1 -- Saturday -> Friday
      else result
    end;
  end loop;

  return result;
end;
$$;
