export const VOICE_CHANNEL_DENIAL =
    'Someone is using Barracks-Bot in another voice channel. Join the same voice channel to add tracks. You can try Barracks Music instead using `b!play [query]`.';

export function canControlMusic(member, player) {
    const memberChannel = member?.voice?.channel;
    if (!memberChannel || !player?.voiceChannel) {
        return false;
    }
    return memberChannel.id === player.voiceChannel;
}

export function requireVoiceChannel(member) {
    return Boolean(member?.voice?.channel);
}
