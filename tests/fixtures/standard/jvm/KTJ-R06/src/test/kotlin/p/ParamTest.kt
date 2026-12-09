package p

import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

@JvmInline
value class Id(val v: Int)

class ParamTest {
    @ParameterizedTest
    @ValueSource(ints = [1])
    fun withId(id: Id) {
        Sut.work()
    }

    @ParameterizedTest
    @ValueSource(ints = [1])
    fun withList(ids: List<Id>) {
        Sut.work()
    }
}
