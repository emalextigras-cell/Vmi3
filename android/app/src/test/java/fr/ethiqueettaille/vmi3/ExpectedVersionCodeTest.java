package fr.ethiqueettaille.vmi3;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ExpectedVersionCodeTest {

    @Test
    public void accepteInteger163() {
        // Cas réel du bug : Capacitor livre 163 comme Integer, pas Long.
        assertEquals(Long.valueOf(163L), ExpectedVersionCode.parse(Integer.valueOf(163)));
    }

    @Test
    public void accepteLong163() {
        assertEquals(Long.valueOf(163L), ExpectedVersionCode.parse(Long.valueOf(163L)));
    }

    @Test
    public void accepteLongAuDelaDeInt() {
        long grand = (long) Integer.MAX_VALUE + 1L;
        assertEquals(Long.valueOf(grand), ExpectedVersionCode.parse(Long.valueOf(grand)));
    }

    @Test
    public void refuseAbsentEtNonPositif() {
        assertNull(ExpectedVersionCode.parse(null));
        assertNull(ExpectedVersionCode.parse(Integer.valueOf(0)));
        assertNull(ExpectedVersionCode.parse(Long.valueOf(0L)));
        assertNull(ExpectedVersionCode.parse(Integer.valueOf(-163)));
        assertNull(ExpectedVersionCode.parse(Long.valueOf(-163L)));
    }

    @Test
    public void refuseVoisinsInvalides() {
        // Voisins du cas valide : même valeur apparente, type non entier.
        assertNull(ExpectedVersionCode.parse(Double.valueOf(163.0)));
        assertNull(ExpectedVersionCode.parse("163"));
        assertNull(ExpectedVersionCode.parse(Boolean.TRUE));
    }
}
