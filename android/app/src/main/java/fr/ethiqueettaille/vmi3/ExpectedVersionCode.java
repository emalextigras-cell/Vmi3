package fr.ethiqueettaille.vmi3;

/**
 * Lecture stricte de la version attendue d'une mise à jour.
 *
 * <p>Capacitor livre les petits nombres JSON comme des {@link Integer} Java
 * et les grands comme des {@link Long}. {@code PluginCall.getLong} rend
 * {@code null} pour un {@code Integer}, ce qui faisait annuler la mise à
 * jour 163 comme si la version attendue était absente. On accepte donc ces
 * deux types entiers, et rien d'autre : ni chaîne, ni nombre décimal, ni
 * booléen, ni valeur nulle ou négative.</p>
 */
final class ExpectedVersionCode {

    private ExpectedVersionCode() {
    }

    /**
     * @return la version attendue strictement positive, ou {@code null} si
     *         la valeur brute est absente ou invalide
     */
    static Long parse(Object raw) {
        final long value;
        if (raw instanceof Integer) {
            value = ((Integer) raw).longValue();
        } else if (raw instanceof Long) {
            value = ((Long) raw).longValue();
        } else {
            return null;
        }
        return value > 0 ? value : null;
    }
}
