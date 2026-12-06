// Logo KitaPay (Clean Handcrafted Typography - High Legibility)
// - Huruf 'a' sans-serif single-story dengan tangkai vertikal tegas (tidak bulat seperti huruf 'o')
// - Huruf 'Y' proporsional dengan cabang seimbang & tiang tengah solid (tidak terpotong / tidak tampak seperti 'v')
// - Titik atas huruf 'i' berwarna Biru Cyan (#00DDFD), badan huruf Putih Bersih

const cyan = '\x1b[96;1m\x1b[38;2;0;221;253m';
const white = '\x1b[97;1m';
const reset = '\x1b[0m';

const KITAPAY_WHITE_LOGO = [
    `  ${white}██   ██${reset}  ${cyan}██${reset}                    ${white}██████▄${reset}          ${white}██   ██${reset}`,
    `  ${white}██  ██${reset}         ${white}██        ██${reset}    ${white}██   ██${reset}      ${white}██${reset}  ${white}██   ██${reset}`,
    `  ${white}█████▀${reset}   ${white}██${reset}  ${white}██████${reset}  ${white}▄█████${reset}    ${white}██████▀${reset}  ${white}▄█████${reset}   ${white}▀████${reset} `,
    `  ${white}██  ██▄${reset}  ${white}██${reset}    ${white}██${reset}    ${white}██  ██${reset}    ${white}██${reset}       ${white}██  ██${reset}     ${white}██${reset}  `,
    `  ${white}██   ██${reset}  ${white}██${reset}    ${white}▀██▄${reset}  ${white}▀█████${reset}    ${white}██${reset}       ${white}▀█████${reset}     ${white}██${reset}  `
].join('\n');

module.exports = { KITAPAY_WHITE_LOGO };
