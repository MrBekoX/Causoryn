package p

import org.testng.annotations.Test

internal class InternalNgTest {
    @Test
    internal fun internalTest() {
        Sut.work()
    }

    @Test
    fun publicTest() {
        Sut.work()
    }
}
