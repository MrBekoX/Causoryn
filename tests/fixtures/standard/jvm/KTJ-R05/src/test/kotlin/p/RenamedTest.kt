package p

import org.junit.jupiter.api.Test

class RenamedTest {
    @Test
    @JvmName("renamedOnJvm")
    fun renamed() {
        Sut.work()
    }

    @Test
    fun plain() {
        Sut.work()
    }
}
