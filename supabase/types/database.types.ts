
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "graphql_public": {
          Tables: {
            [_ in never]: never
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "graphql":
{ Args: { "extensions"?: Json,"operationName"?: string,"query"?: string,"variables"?: Json }; Returns: Json
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        },"public": {
          Tables: {
            "agent_settings": {
                  Row: {
                    "check_in_mode": string,"notify_care": boolean,"notify_morning": boolean,"notify_weekly_insight": boolean,"plant_id": string,"quiet_end": string,"quiet_start": string,"show_on_lock_screen": boolean,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "check_in_mode"?: string,"notify_care"?: boolean,"notify_morning"?: boolean,"notify_weekly_insight"?: boolean,"plant_id": string,"quiet_end"?: string,"quiet_start"?: string,"show_on_lock_screen"?: boolean,"updated_at"?: string
                  }
                  Update: {
                    "check_in_mode"?: string,"notify_care"?: boolean,"notify_morning"?: boolean,"notify_weekly_insight"?: boolean,"plant_id"?: string,"quiet_end"?: string,"quiet_start"?: string,"show_on_lock_screen"?: boolean,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "agent_settings_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_settings_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_settings_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_settings_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plants"
      referencedColumns: ["id"]
    }
                  ]
                },"agent_state": {
                  Row: {
                    "held_needs": (string)[],"last_mood": string | null,"last_mood_since": string | null,"last_tick_at": string | null,"plant_id": string,"tick_lease_until": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "held_needs"?: (string)[],"last_mood"?: string | null,"last_mood_since"?: string | null,"last_tick_at"?: string | null,"plant_id": string,"tick_lease_until"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "held_needs"?: (string)[],"last_mood"?: string | null,"last_mood_since"?: string | null,"last_tick_at"?: string | null,"plant_id"?: string,"tick_lease_until"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "agent_state_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_state_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_state_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "agent_state_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plants"
      referencedColumns: ["id"]
    }
                  ]
                },"care_events": {
                  Row: {
                    "created_at": string,"id": number,"kind": string,"note": string | null,"occurred_at": string,"plant_id": string,"source": string,"source_message_id": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: never,"kind": string,"note"?: string | null,"occurred_at": string,"plant_id": string,"source": string,"source_message_id"?: number | null
                  }
                  Update: {
                    "created_at"?: string,"id"?: never,"kind"?: string,"note"?: string | null,"occurred_at"?: string,"plant_id"?: string,"source"?: string,"source_message_id"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "care_events_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_events_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_events_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_events_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plants"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "care_events_source_message_id_fkey"
      columns: ["source_message_id"]
isOneToOne: false
      referencedRelation: "chat_messages"
      referencedColumns: ["id"]
    }
                  ]
                },"care_log_requests": {
                  Row: {
                    "created_at": string,"event_ids": (number)[],"idempotency_key": string,"message_ids": (number)[],"plant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"event_ids"?: (number)[],"idempotency_key": string,"message_ids"?: (number)[],"plant_id": string
                  }
                  Update: {
                    "created_at"?: string,"event_ids"?: (number)[],"idempotency_key"?: string,"message_ids"?: (number)[],"plant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "care_log_requests_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_log_requests_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_log_requests_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "care_log_requests_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plants"
      referencedColumns: ["id"]
    }
                  ]
                },"chat_messages": {
                  Row: {
                    "based_on_reading_at": string | null,"content": string,"created_at": string,"dedupe_key": string | null,"error": string | null,"id": number,"kind": string,"model": string | null,"payload": NonNullable<Json>,"plant_id": string,"reply_to": number | null,"role": string,"tokens_in": number | null,"tokens_out": number | null,"trigger": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "based_on_reading_at"?: string | null,"content": string,"created_at"?: string,"dedupe_key"?: string | null,"error"?: string | null,"id"?: never,"kind"?: string,"model"?: string | null,"payload"?: NonNullable<Json>,"plant_id": string,"reply_to"?: number | null,"role": string,"tokens_in"?: number | null,"tokens_out"?: number | null,"trigger"?: string | null
                  }
                  Update: {
                    "based_on_reading_at"?: string | null,"content"?: string,"created_at"?: string,"dedupe_key"?: string | null,"error"?: string | null,"id"?: never,"kind"?: string,"model"?: string | null,"payload"?: NonNullable<Json>,"plant_id"?: string,"reply_to"?: number | null,"role"?: string,"tokens_in"?: number | null,"tokens_out"?: number | null,"trigger"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "chat_messages_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "chat_messages_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "chat_messages_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "chat_messages_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plants"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "chat_messages_reply_to_fkey"
      columns: ["reply_to"]
isOneToOne: true
      referencedRelation: "chat_messages"
      referencedColumns: ["id"]
    }
                  ]
                },"devices": {
                  Row: {
                    "climate_sensor": string | null,"created_at": string,"fw": string | null,"id": string,"last_seen_at": string | null,"owner_id": string | null,"plant_id": string | null,"soil_calibrated_at": string | null,"soil_dry_raw": number | null,"soil_wet_raw": number | null,"status": string,"status_changed_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "climate_sensor"?: string | null,"created_at"?: string,"fw"?: string | null,"id": string,"last_seen_at"?: string | null,"owner_id"?: string | null,"plant_id"?: string | null,"soil_calibrated_at"?: string | null,"soil_dry_raw"?: number | null,"soil_wet_raw"?: number | null,"status"?: string,"status_changed_at"?: string | null
                  }
                  Update: {
                    "climate_sensor"?: string | null,"created_at"?: string,"fw"?: string | null,"id"?: string,"last_seen_at"?: string | null,"owner_id"?: string | null,"plant_id"?: string | null,"soil_calibrated_at"?: string | null,"soil_dry_raw"?: number | null,"soil_wet_raw"?: number | null,"status"?: string,"status_changed_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "devices_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "devices_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "devices_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "devices_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: true
      referencedRelation: "plants"
      referencedColumns: ["id"]
    }
                  ]
                },"gateways": {
                  Row: {
                    "buffer_depth": number | null,"id": string,"last_seen_at": string,"owner_id": string | null,"version": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "buffer_depth"?: number | null,"id": string,"last_seen_at"?: string,"owner_id"?: string | null,"version"?: string | null
                  }
                  Update: {
                    "buffer_depth"?: number | null,"id"?: string,"last_seen_at"?: string,"owner_id"?: string | null,"version"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"insights": {
                  Row: {
                    "body": string,"created_at": string,"id": number,"kind": string,"message_id": number | null,"period_end": string,"period_start": string,"plant_id": string,"read_at": string | null,"title": string
                  }
                  ComputedFields: never
                  Insert: {
                    "body": string,"created_at"?: string,"id"?: never,"kind": string,"message_id"?: number | null,"period_end": string,"period_start": string,"plant_id": string,"read_at"?: string | null,"title": string
                  }
                  Update: {
                    "body"?: string,"created_at"?: string,"id"?: never,"kind"?: string,"message_id"?: number | null,"period_end"?: string,"period_start"?: string,"plant_id"?: string,"read_at"?: string | null,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "insights_message_id_fkey"
      columns: ["message_id"]
isOneToOne: false
      referencedRelation: "chat_messages"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "insights_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "insights_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "insights_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "insights_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plants"
      referencedColumns: ["id"]
    }
                  ]
                },"plant_profiles": {
                  Row: {
                    "care_notes": string,"common_name": string,"id": string,"scientific_name": string,"sources": (string)[],"thresholds": NonNullable<Json>
                  }
                  ComputedFields: never
                  Insert: {
                    "care_notes": string,"common_name": string,"id": string,"scientific_name": string,"sources"?: (string)[],"thresholds": NonNullable<Json>
                  }
                  Update: {
                    "care_notes"?: string,"common_name"?: string,"id"?: string,"scientific_name"?: string,"sources"?: (string)[],"thresholds"?: NonNullable<Json>
                  }
                  Relationships: [
                    
                  ]
                },"plants": {
                  Row: {
                    "chat_last_read_id": number | null,"created_at": string,"id": string,"location": string | null,"nickname": string,"owner_id": string,"profile_id": string,"threshold_overrides": NonNullable<Json>,"timezone": string
                  }
                  ComputedFields: never
                  Insert: {
                    "chat_last_read_id"?: number | null,"created_at"?: string,"id"?: string,"location"?: string | null,"nickname"?: string,"owner_id": string,"profile_id": string,"threshold_overrides"?: NonNullable<Json>,"timezone"?: string
                  }
                  Update: {
                    "chat_last_read_id"?: number | null,"created_at"?: string,"id"?: string,"location"?: string | null,"nickname"?: string,"owner_id"?: string,"profile_id"?: string,"threshold_overrides"?: NonNullable<Json>,"timezone"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "plants_profile_id_fkey"
      columns: ["profile_id"]
isOneToOne: false
      referencedRelation: "plant_profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"push_subscriptions": {
                  Row: {
                    "created_at": string,"disabled_at": string | null,"id": number,"keys": NonNullable<Json>,"last_seen_at": string,"owner_id": string,"platform": string,"token": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"disabled_at"?: string | null,"id"?: never,"keys"?: NonNullable<Json>,"last_seen_at"?: string,"owner_id"?: string,"platform": string,"token": string
                  }
                  Update: {
                    "created_at"?: string,"disabled_at"?: string | null,"id"?: never,"keys"?: NonNullable<Json>,"last_seen_at"?: string,"owner_id"?: string,"platform"?: string,"token"?: string
                  }
                  Relationships: [
                    
                  ]
                },"readings": {
                  Row: {
                    "boot_id": string,"clock_source": string,"device_id": string,"humidity_pct": number | null,"id": number,"lux": number | null,"received_at": string,"recorded_at": string,"rssi_dbm": number | null,"seq": number,"soil_raw": number | null,"temperature_c": number | null,"uptime_ms": number
                  }
                  ComputedFields: never
                  Insert: {
                    "boot_id": string,"clock_source"?: string,"device_id": string,"humidity_pct"?: number | null,"id"?: never,"lux"?: number | null,"received_at"?: string,"recorded_at": string,"rssi_dbm"?: number | null,"seq": number,"soil_raw"?: number | null,"temperature_c"?: number | null,"uptime_ms": number
                  }
                  Update: {
                    "boot_id"?: string,"clock_source"?: string,"device_id"?: string,"humidity_pct"?: number | null,"id"?: never,"lux"?: number | null,"received_at"?: string,"recorded_at"?: string,"rssi_dbm"?: number | null,"seq"?: number,"soil_raw"?: number | null,"temperature_c"?: number | null,"uptime_ms"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "readings_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"readings_daily": {
                  Row: {
                    "bucket": string,"device_id": string,"humidity_pct_avg": number | null,"humidity_pct_max": number | null,"humidity_pct_min": number | null,"humidity_pct_n": number,"lux_avg": number | null,"lux_max": number | null,"lux_min": number | null,"lux_n": number,"n": number,"sealed": boolean,"soil_raw_avg": number | null,"soil_raw_counts": (number)[],"soil_raw_max": number | null,"soil_raw_min": number | null,"soil_raw_n": number,"soil_raw_values": (number)[],"temperature_c_avg": number | null,"temperature_c_max": number | null,"temperature_c_min": number | null,"temperature_c_n": number
                  }
                  ComputedFields: never
                  Insert: {
                    "bucket": string,"device_id": string,"humidity_pct_avg"?: number | null,"humidity_pct_max"?: number | null,"humidity_pct_min"?: number | null,"humidity_pct_n": number,"lux_avg"?: number | null,"lux_max"?: number | null,"lux_min"?: number | null,"lux_n": number,"n": number,"sealed"?: boolean,"soil_raw_avg"?: number | null,"soil_raw_counts"?: (number)[],"soil_raw_max"?: number | null,"soil_raw_min"?: number | null,"soil_raw_n": number,"soil_raw_values"?: (number)[],"temperature_c_avg"?: number | null,"temperature_c_max"?: number | null,"temperature_c_min"?: number | null,"temperature_c_n": number
                  }
                  Update: {
                    "bucket"?: string,"device_id"?: string,"humidity_pct_avg"?: number | null,"humidity_pct_max"?: number | null,"humidity_pct_min"?: number | null,"humidity_pct_n"?: number,"lux_avg"?: number | null,"lux_max"?: number | null,"lux_min"?: number | null,"lux_n"?: number,"n"?: number,"sealed"?: boolean,"soil_raw_avg"?: number | null,"soil_raw_counts"?: (number)[],"soil_raw_max"?: number | null,"soil_raw_min"?: number | null,"soil_raw_n"?: number,"soil_raw_values"?: (number)[],"temperature_c_avg"?: number | null,"temperature_c_max"?: number | null,"temperature_c_min"?: number | null,"temperature_c_n"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "readings_daily_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_daily_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"readings_hourly": {
                  Row: {
                    "bucket": string,"device_id": string,"humidity_pct_avg": number | null,"humidity_pct_max": number | null,"humidity_pct_min": number | null,"humidity_pct_n": number,"lux_avg": number | null,"lux_max": number | null,"lux_min": number | null,"lux_n": number,"n": number,"sealed": boolean,"soil_raw_avg": number | null,"soil_raw_counts": (number)[],"soil_raw_max": number | null,"soil_raw_min": number | null,"soil_raw_n": number,"soil_raw_values": (number)[],"temperature_c_avg": number | null,"temperature_c_max": number | null,"temperature_c_min": number | null,"temperature_c_n": number
                  }
                  ComputedFields: never
                  Insert: {
                    "bucket": string,"device_id": string,"humidity_pct_avg"?: number | null,"humidity_pct_max"?: number | null,"humidity_pct_min"?: number | null,"humidity_pct_n": number,"lux_avg"?: number | null,"lux_max"?: number | null,"lux_min"?: number | null,"lux_n": number,"n": number,"sealed"?: boolean,"soil_raw_avg"?: number | null,"soil_raw_counts"?: (number)[],"soil_raw_max"?: number | null,"soil_raw_min"?: number | null,"soil_raw_n": number,"soil_raw_values"?: (number)[],"temperature_c_avg"?: number | null,"temperature_c_max"?: number | null,"temperature_c_min"?: number | null,"temperature_c_n": number
                  }
                  Update: {
                    "bucket"?: string,"device_id"?: string,"humidity_pct_avg"?: number | null,"humidity_pct_max"?: number | null,"humidity_pct_min"?: number | null,"humidity_pct_n"?: number,"lux_avg"?: number | null,"lux_max"?: number | null,"lux_min"?: number | null,"lux_n"?: number,"n"?: number,"sealed"?: boolean,"soil_raw_avg"?: number | null,"soil_raw_counts"?: (number)[],"soil_raw_max"?: number | null,"soil_raw_min"?: number | null,"soil_raw_n"?: number,"soil_raw_values"?: (number)[],"temperature_c_avg"?: number | null,"temperature_c_max"?: number | null,"temperature_c_min"?: number | null,"temperature_c_n"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "readings_hourly_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_hourly_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"reminders": {
                  Row: {
                    "cancelled_at": string | null,"created_at": string,"due_at": string,"id": number,"kind": string,"plant_id": string,"sent_at": string | null,"sent_message_id": number | null,"source_message_id": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cancelled_at"?: string | null,"created_at"?: string,"due_at": string,"id"?: never,"kind": string,"plant_id": string,"sent_at"?: string | null,"sent_message_id"?: number | null,"source_message_id"?: number | null
                  }
                  Update: {
                    "cancelled_at"?: string | null,"created_at"?: string,"due_at"?: string,"id"?: never,"kind"?: string,"plant_id"?: string,"sent_at"?: string | null,"sent_message_id"?: number | null,"source_message_id"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "reminders_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "chat_unread_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "reminders_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_mood_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "reminders_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["plant_id"]
    },{
      foreignKeyName: "reminders_plant_id_fkey"
      columns: ["plant_id"]
isOneToOne: false
      referencedRelation: "plants"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "reminders_sent_message_id_fkey"
      columns: ["sent_message_id"]
isOneToOne: false
      referencedRelation: "chat_messages"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "reminders_source_message_id_fkey"
      columns: ["source_message_id"]
isOneToOne: false
      referencedRelation: "chat_messages"
      referencedColumns: ["id"]
    }
                  ]
                },"rollup_late_checked": {
                  Row: {
                    "reading_id": number
                  }
                  ComputedFields: never
                  Insert: {
                    "reading_id": number
                  }
                  Update: {
                    "reading_id"?: number
                  }
                  Relationships: [
                    
                  ]
                },"rollup_seals": {
                  Row: {
                    "device_id": string,"late_rows_ignored": number,"sealed_before": string
                  }
                  ComputedFields: never
                  Insert: {
                    "device_id": string,"late_rows_ignored"?: number,"sealed_before": string
                  }
                  Update: {
                    "device_id"?: string,"late_rows_ignored"?: number,"sealed_before"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "rollup_seals_device_id_fkey"
      columns: ["device_id"]
isOneToOne: true
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "rollup_seals_device_id_fkey"
      columns: ["device_id"]
isOneToOne: true
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"rollup_state": {
                  Row: {
                    "id": boolean,"processed_until": string
                  }
                  ComputedFields: never
                  Insert: {
                    "id"?: boolean,"processed_until"?: string
                  }
                  Update: {
                    "id"?: boolean,"processed_until"?: string
                  }
                  Relationships: [
                    
                  ]
                }
          }
          Views: {
            "chat_unread_v": {
                  Row: {
                    "first_unread_id": number | null,"last_read_id": number | null,"plant_id": string,"unread_count": number | null
                  }
                  ComputedFields: never
                  Insert: {
                           "first_unread_id"?: never,"last_read_id"?: number | null,"plant_id"?: string | null,"unread_count"?: never
                         }
                        Update: {
                           "first_unread_id"?: never,"last_read_id"?: number | null,"plant_id"?: string | null,"unread_count"?: never
                         }
                        Relationships: [
                    
                  ]
                },"plant_mood_v": {
                  Row: {
                    "based_on_reading_at": string | null,"computed_at": string | null,"detail": string | null,"headline": string | null,"in_quiet_hours": boolean | null,"metric": string | null,"mood": string | null,"plant_id": string,"since": string | null
                  }
                  ComputedFields: never
                  Relationships: [
                    
                  ]
                },"plant_status_v": {
                  Row: {
                    "computed_at": string | null,"device_id": string | null,"device_status": string | null,"humidity_label": string | null,"humidity_status": string | null,"issues": (string)[] | null,"latest_reading_at": string | null,"light_label": string | null,"light_status": string | null,"overall": string | null,"overall_label": string | null,"plant_id": string,"soil_calibrated": boolean | null,"soil_label": string | null,"soil_status": string | null,"summary": string | null,"temperature_label": string | null,"temperature_status": string | null
                  }
                  ComputedFields: never
                  Relationships: [
                    
                  ]
                },"readings_daily_v": {
                  Row: {
                    "bucket": string,"device_id": string,"humidity_pct_avg": number | null,"humidity_pct_max": number | null,"humidity_pct_min": number | null,"humidity_pct_n": number,"lux_avg": number | null,"lux_max": number | null,"lux_min": number | null,"lux_n": number,"n": number,"sealed": boolean,"soil_pct_avg": number | null,"soil_pct_max": number | null,"soil_pct_min": number | null,"soil_raw_avg": number | null,"soil_raw_counts": (number)[],"soil_raw_max": number | null,"soil_raw_min": number | null,"soil_raw_n": number,"soil_raw_values": (number)[],"temperature_c_avg": number | null,"temperature_c_max": number | null,"temperature_c_min": number | null,"temperature_c_n": number
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "readings_daily_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_daily_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"readings_hourly_v": {
                  Row: {
                    "bucket": string,"device_id": string,"humidity_pct_avg": number | null,"humidity_pct_max": number | null,"humidity_pct_min": number | null,"humidity_pct_n": number,"lux_avg": number | null,"lux_max": number | null,"lux_min": number | null,"lux_n": number,"n": number,"sealed": boolean,"soil_pct_avg": number | null,"soil_pct_max": number | null,"soil_pct_min": number | null,"soil_raw_avg": number | null,"soil_raw_counts": (number)[],"soil_raw_max": number | null,"soil_raw_min": number | null,"soil_raw_n": number,"soil_raw_values": (number)[],"temperature_c_avg": number | null,"temperature_c_max": number | null,"temperature_c_min": number | null,"temperature_c_n": number
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "readings_hourly_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_hourly_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                },"readings_v": {
                  Row: {
                    "boot_id": string,"clock_source": string,"device_id": string,"humidity_pct": number | null,"id": number,"lux": number | null,"received_at": string,"recorded_at": string,"rssi_dbm": number | null,"seq": number,"soil_pct": number | null,"soil_raw": number | null,"temperature_c": number | null,"uptime_ms": number
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "readings_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "devices"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "readings_device_id_fkey"
      columns: ["device_id"]
isOneToOne: false
      referencedRelation: "plant_status_v"
      referencedColumns: ["device_id"]
    }
                  ]
                }
          }
          Functions: {
            "agent_due_plants":
{ Args: { "p_now"?: string }; Returns: {
              "based_on_reading_at": string,"check_in_mode": string,"detail": string,"due_reminder_ids": (number)[],"has_messages": boolean,"headline": string,"held_needs": (string)[],"in_quiet_hours": boolean,"last_by_trigger": Json,"last_care_at": string,"last_mood": string,"last_mood_since": string,"local_now": string,"mood": string,"mood_metric": string,"mood_since": string,"nickname": string,"notify_care": boolean,"notify_morning": boolean,"notify_weekly_insight": boolean,"owner_id": string,"plant_id": string,"quiet_end": string,"quiet_start": string,"show_on_lock_screen": boolean,"timezone": string
            }[]
                           },
"agent_quiet_at":
{ Args: { "p_now": string,"p_plant_id": string }; Returns: boolean
                           },
"agent_tick_claim":
{ Args: { "p_plant_id": string,"p_seconds"?: number }; Returns: boolean
                           },
"agent_tick_release":
{ Args: { "p_plant_id": string }; Returns: undefined
                           },
"apply_retention":
{ Args: Record<PropertyKey, never>; Returns: undefined
                           },
"care_event_label":
{ Args: { "p_at": string,"p_kinds": (string)[],"p_timezone": string }; Returns: string
                           },
"care_log_apply":
{ Args: { "p_idempotency_key"?: string,"p_kinds": (string)[],"p_note"?: string,"p_occurred_at"?: string,"p_owner_id": string,"p_plant_id": string,"p_source"?: string,"p_source_message_id"?: number }; Returns: Json
                           },
"care_overview":
{ Args: { "p_plant_id": string }; Returns: Json
                           },
"chat_admit":
{ Args: { "p_content": string,"p_owner_id": string,"p_plant_id": string }; Returns: {
              "based_on_reading_at": string | null,
"content": string,
"created_at": string,
"dedupe_key": string | null,
"error": string | null,
"id": number,
"kind": string,
"model": string | null,
"payload": NonNullable<Json>,
"plant_id": string,
"reply_to": number | null,
"role": string,
"tokens_in": number | null,
"tokens_out": number | null,
"trigger": string | null
            }
                          SetofOptions: {
        from: "*"
        to: "chat_messages"
        isOneToOne: true
        isSetofReturn: false
      } },
"device_offline_periods":
{ Args: { "p_device_id": string,"p_from": string,"p_to": string }; Returns: {
              "cause": string,"duration_s": number,"ended_at": string,"ongoing": boolean,"started_at": string
            }[]
                           },
"effective_thresholds":
{ Args: { "p_plant_id": string }; Returns: Json
                           },
"in_middle_half":
{ Args: { "t": Json,"v": number }; Returns: boolean
                           },
"mark_chat_read":
{ Args: { "p_message_id": number,"p_plant_id": string }; Returns: number
                           },
"mark_insight_read":
{ Args: { "p_insight_id": number }; Returns: {
              "body": string,
"created_at": string,
"id": number,
"kind": string,
"message_id": number | null,
"period_end": string,
"period_start": string,
"plant_id": string,
"read_at": string | null,
"title": string
            }
                          SetofOptions: {
        from: "*"
        to: "insights"
        isOneToOne: true
        isSetofReturn: false
      } },
"rebuild_daily_for_timezone":
{ Args: { "p_device_id": string }; Returns: undefined
                           },
"rebuild_rollups":
{ Args: { "p_device_id": string,"p_from": string,"p_to": string }; Returns: undefined
                           },
"refresh_rollups":
{ Args: Record<PropertyKey, never>; Returns: undefined
                           },
"register_push":
{ Args: { "p_keys"?: Json,"p_platform": string,"p_token": string }; Returns: {
              "created_at": string,
"disabled_at": string | null,
"id": number,
"keys": NonNullable<Json>,
"last_seen_at": string,
"owner_id": string,
"platform": string,
"token": string
            }
                          SetofOptions: {
        from: "*"
        to: "push_subscriptions"
        isOneToOne: true
        isSetofReturn: false
      } },
"reminder_set":
{ Args: { "p_due_at": string,"p_idempotency_key"?: string,"p_kind"?: string,"p_owner_id": string,"p_plant_id": string,"p_source_message_id": number }; Returns: {
              "cancelled_at": string | null,
"created_at": string,
"due_at": string,
"id": number,
"kind": string,
"plant_id": string,
"sent_at": string | null,
"sent_message_id": number | null,
"source_message_id": number | null
            }
                          SetofOptions: {
        from: "*"
        to: "reminders"
        isOneToOne: true
        isSetofReturn: false
      } },
"rollup_aggregate":
{ Args: { "p_device_ids": (string)[],"p_ends": (string)[],"p_starts": (string)[] }; Returns: {
              "bucket_start": string,"device_id": string,"humidity_pct_avg": number,"humidity_pct_max": number,"humidity_pct_min": number,"humidity_pct_n": number,"lux_avg": number,"lux_max": number,"lux_min": number,"lux_n": number,"n": number,"soil_raw_avg": number,"soil_raw_counts": (number)[],"soil_raw_max": number,"soil_raw_min": number,"soil_raw_n": number,"soil_raw_values": (number)[],"temperature_c_avg": number,"temperature_c_max": number,"temperature_c_min": number,"temperature_c_n": number
            }[]
                           },
"rollup_catch_up":
{ Args: Record<PropertyKey, never>; Returns: undefined
                           },
"rollup_count_late":
{ Args: { "p_after": string,"p_until": string }; Returns: undefined
                           },
"rollup_write_daily":
{ Args: { "p_days": (string)[],"p_device_ids": (string)[] }; Returns: number
                           },
"rollup_write_hourly":
{ Args: { "p_buckets": (string)[],"p_device_ids": (string)[] }; Returns: number
                           },
"soil_pct":
{ Args: { "dry_raw": number,"raw": number,"wet_raw": number }; Returns: number
                           },
"soil_pct_avg":
{ Args: { "cnts": (number)[],"dry_raw": number,"vals": (number)[],"wet_raw": number }; Returns: number
                           },
"threshold_status":
{ Args: { "t": Json,"v": number }; Returns: string
                           },
"unregister_push":
{ Args: { "p_token": string }; Returns: boolean
                           },
"valid_threshold_overrides":
{ Args: { "o": Json }; Returns: boolean
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "graphql_public": {
          Enums: {
            
          }
        },"public": {
          Enums: {
            
          }
        }
} as const
