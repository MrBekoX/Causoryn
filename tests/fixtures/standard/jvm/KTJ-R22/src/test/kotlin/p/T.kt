package p

import kotlin.test.Test

sealed class Shape {
    @Test
    fun area() {
        Sut.work()
    }

    object Unit0 : Shape()

    class Square : Shape()
}
