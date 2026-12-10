package p

import org.testng.annotations.Test

@Test
class KA {
    fun a() { Sut.work() }
    fun u(): Unit { Sut.work() }
    suspend fun sus() { Sut.work() }
    @JvmSynthetic
    fun synth() { Sut.work() }
    inline fun <reified T> reif() { Sut.work() }
    fun withDefault(x: Int = 1) { Sut.work() }
    private fun hidden() { Sut.work() }
    protected fun prot() { Sut.work() }
}
