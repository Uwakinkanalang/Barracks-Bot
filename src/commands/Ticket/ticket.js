import ticketCore from './ticket_core.js';
import claim from './claim.js';
import close from './close.js';
import priority from './priority.js';

const handlers = {
    setup: ticketCore,
    dashboard: ticketCore,
    claim,
    close,
    priority,
};

const ticketPayload = ticketCore.data.toJSON();
const legacyHandlers = { claim, close, priority };
const legacySubcommands = Object.entries(legacyHandlers).map(([name, command]) => {
    const source = command.data.toJSON();
    return {
        type: 1,
        name,
        description: source.description,
        ...(source.options?.length ? { options: source.options } : {}),
    };
});

const payload = {
    ...ticketPayload,
    default_member_permissions: null,
    options: [...(ticketPayload.options || []), ...legacySubcommands],
};

export default {
    data: {
        name: 'ticket',
        toJSON: () => payload,
    },
    category: 'Ticket',
    async execute(interaction, guildConfig, client) {
        const subcommand = interaction.options.getSubcommand();
        const handler = handlers[subcommand];
        if (!handler) throw new Error(`Unknown ticket subcommand: ${subcommand}`);
        return handler.execute(interaction, guildConfig, client);
    },
};
