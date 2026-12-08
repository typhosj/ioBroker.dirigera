import * as utils from '@iobroker/adapter-core';

class Dirigera extends utils.Adapter {
    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'dirigera' });
        this.on('ready', this.onReady.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
    }

    private onUnload(callback: () => void): void {
        callback();
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Dirigera(options);
} else {
    // otherwise start the instance directly
    (() => new Dirigera())();
}
