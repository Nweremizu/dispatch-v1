-- Dispatch-V1 PostGIS Spatial Indexes
-- GiST (Generalized Search Tree) indexes for O(log N) spatial queries

-- Riders Indexes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_riders_current_location_gist 
ON riders USING GIST (current_location);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_riders_status 
ON riders (status) WHERE status = 'available';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_riders_status_location 
ON riders (status) INCLUDE (current_location, vehicle_type, rating)
WHERE status = 'available';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_riders_external_id 
ON riders (external_id);

-- Trips Indexes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_pickup_location_gist 
ON trips USING GIST (pickup_location);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_dropoff_location_gist 
ON trips USING GIST (dropoff_location);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_route_gist 
ON trips USING GIST (route);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_status 
ON trips (status);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_user_requested 
ON trips (user_id, requested_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_rider_completed 
ON trips (rider_id, completed_at DESC) 
WHERE rider_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_pending 
ON trips (requested_at) 
WHERE status = 'pending';

-- Location History Indexes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_location_history_location_gist 
ON location_history USING GIST (location);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_location_history_rider_time 
ON location_history (rider_id, recorded_at DESC);

-- Geofences Indexes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_geofences_boundary_gist 
ON geofences USING GIST (boundary);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_geofences_active 
ON geofences (zone_type) 
WHERE is_active = true;

-- Trip Events Indexes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trip_events_trip_created 
ON trip_events (trip_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trip_events_type 
ON trip_events (event_type, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trip_events_location_gist 
ON trip_events USING GIST (location);

ANALYZE riders;
ANALYZE trips;
ANALYZE geofences;
ANALYZE trip_events;
