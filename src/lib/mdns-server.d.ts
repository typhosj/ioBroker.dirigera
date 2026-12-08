declare module 'mdns-server' {
    interface MdnsQuestion {
        name: string;
        type: string;
    }
    interface MdnsServer {
        on(event: 'response', listener: (response: unknown) => void): void;
        on(event: 'ready', listener: () => void): void;
        on(event: 'error', listener: (error: Error) => void): void;
        query(questions: MdnsQuestion[]): void;
        initServer(): void;
        destroy(): void;
    }
    function createMdnsServer(options: { reuseAddr?: boolean; loopback?: boolean; noInit?: boolean }): MdnsServer;
    export = createMdnsServer;
}
