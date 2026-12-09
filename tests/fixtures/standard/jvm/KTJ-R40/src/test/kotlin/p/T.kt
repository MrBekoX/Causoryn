package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

abstract class Base {
    @Test
    protected open fun x() {
        Sut.work()
    }
}

@Test
class T : Base() {
    override fun x() {
        Sut.work()
    }

    fun y() {
        Sut.work()
    }
}
