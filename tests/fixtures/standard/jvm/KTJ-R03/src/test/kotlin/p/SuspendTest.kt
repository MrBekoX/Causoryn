package p

import org.junit.jupiter.api.Test

class SuspendTest {
    @Test
    suspend fun suspending() {
        Sut.work()
    }

    @Test
    fun plain() {
        Sut.work()
    }
}
