module.exports = {
  apps: [
    {
      name: 'video',
      script: './server.js',
      cwd: '/var/www/html/video',
      env: {
        TZ: 'Asia/Tokyo'
      }
    }
  ]
};