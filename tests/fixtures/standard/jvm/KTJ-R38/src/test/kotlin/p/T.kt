package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

abstract class Base {
    internal open fun wire() {
    }
}

@Test
class T : Base() {
    override fun wire() {
        Sut.work()
    }

    fun runs() {
        Sut.work()
    }
}
