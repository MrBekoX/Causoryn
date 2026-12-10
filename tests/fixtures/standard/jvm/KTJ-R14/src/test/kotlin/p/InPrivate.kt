package p

import org.junit.jupiter.api.Test

class Holder {
    private class Priv {
        class Pub {
            @Test
            fun t() {
                Sut.work()
            }
        }
    }
}
