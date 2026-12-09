package p

object Sut {
    fun work() {
    }

    fun ok(): Boolean = true

    fun parse(text: String): Int? = text.toIntOrNull()
}
