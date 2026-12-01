// Known GATT fingerprint hashes (spec §6.3): the hash of a layout that we know an
// adapter reads. It only changes the trial order. Add an entry when a capture
// from real hardware confirms it. Public sources give no complete layouts.
export const FINGERPRINTS: Readonly<Record<string, string>> = {
  // ThermoMaven G1, from two real captures. The string is:
  // "FFFF/FF01:write\nFFFF/FF02:read+notify\nname:TM-WT\nmfr:5707"
  dc12a37461ae940bbd1a51f9c8ff888b292b398dcd49a566aea62e284f624104: 'thermomaven-g1',
};
