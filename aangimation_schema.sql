-- MySQL schema for Aangimation streaming site

-- Shows table (with slug and show image)
CREATE TABLE shows (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    slug VARCHAR(255) UNIQUE NOT NULL,
    description TEXT,
    genres VARCHAR(255),
    image_url VARCHAR(255), -- show poster image
    backdrop_url VARCHAR(255), -- wide backdrop image
    release_year INT
);

-- Optional editorial pins for Spotlight hero
CREATE TABLE IF NOT EXISTS spotlight_pins (
    id INT AUTO_INCREMENT PRIMARY KEY,
    show_id INT NOT NULL,
    `rank` INT NOT NULL DEFAULT 1, -- lower rank appears earlier
    active_from DATE NULL,
    active_to DATE NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (show_id) REFERENCES shows(id)
);

-- Episodes table (with episode image)
CREATE TABLE episodes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    show_id INT NOT NULL,
    season_number INT NOT NULL DEFAULT 1,
    episode_number INT NOT NULL,
    title VARCHAR(255),
    image_url VARCHAR(255), -- episode-image
    FOREIGN KEY (show_id) REFERENCES shows(id)
);

-- Episode servers table
CREATE TABLE episode_servers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    episode_id INT NOT NULL,
    server_name VARCHAR(50) NOT NULL,
    link VARCHAR(255) NOT NULL,
    FOREIGN KEY (episode_id) REFERENCES episodes(id)
);

-- Users table
CREATE TABLE users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    email VARCHAR(100) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    profile_image_url VARCHAR(255),
    is_subscribed BOOLEAN DEFAULT FALSE,
    subscription_expiry DATETIME NULL,
    is_verified BOOLEAN NOT NULL DEFAULT 0,
    verification_token VARCHAR(128) NULL,
    reset_token VARCHAR(128) NULL
);

-- (watch_history removed; using continue_watching instead)

-- Indexes for performance
CREATE INDEX idx_episodes_show_id ON episodes(show_id);
CREATE INDEX idx_episode_servers_episode_id ON episode_servers(episode_id);

-- Watchlist table (unique per user/show)
CREATE TABLE watchlist (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    show_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_watchlist_user_show (user_id, show_id),
    INDEX idx_watchlist_user_id (user_id),
    INDEX idx_watchlist_show_id (show_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (show_id) REFERENCES shows(id)
);

-- Continue watching table (tracks playback position per user/show)
CREATE TABLE continue_watching (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    show_id INT NOT NULL,
    position_seconds INT NOT NULL DEFAULT 0,
    last_watched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_continue_user_show (user_id, show_id),
    INDEX idx_continue_user_id (user_id),
    INDEX idx_continue_show_id (show_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (show_id) REFERENCES shows(id)
);
