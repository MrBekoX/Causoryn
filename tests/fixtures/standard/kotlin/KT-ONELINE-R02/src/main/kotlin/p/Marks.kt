package p

@Target(AnnotationTarget.FUNCTION) annotation class Slow

class Clock {
    fun now() = 1L
}
