# Mira Download Manager

System dependencies: qBittorrent

Deluge will be supported

## Start
- Start Download Manager: `npm run start`
- Start WebServer: `npm run start:server`

Environment variables:

Optional:
- ORMCONFIG: the ormconfig.json path, default is current project root
- APPCONFIG: the config.yml path, default is current project root
- MIRA_SUBTITLE_ARCHIVE_DIR: required for filesystem jobs with translated subtitles.
  Use an absolute, private directory outside the served download tree. Original
  scripts are stored there by Bangumi ID; only the MP4 and AI track go to the
  media directory. Deploy an artifact-aware streaming service before enabling translation.