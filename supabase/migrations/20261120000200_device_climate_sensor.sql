alter table public.devices
  add column climate_sensor text constraint devices_climate_sensor_check check (climate_sensor in ('sht31', 'dht11'));

comment on column public.devices.climate_sensor is
  'Temperature/humidity sensor the firmware currently reads: sht31 or dht11; null when none was detected or unknown.';
