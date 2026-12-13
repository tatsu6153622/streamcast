module.exports = {
  apps: [
    {
      name: 'video',
      script: './server.js',
      env: {
        TZ: 'Asia/Tokyo'
      }
    }
  ]
};