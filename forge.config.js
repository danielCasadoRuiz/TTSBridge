module.exports = {
    packagerConfig: {
        asar: false
    },
    makers: [
        {
            name: '@electron-forge/maker-squirrel',
            config: {
                name: 'tts_bridge'
            }
        }
    ]
};