package p

import org.testng.annotations.Test

@Test
class KB {
    @JvmName("renamed")
    fun original() { Sut.work() }
    fun plain() { Sut.work() }
}

@Test
object KC {
    @JvmStatic
    fun main(args: Array<String>) { Sut.work() }
}
