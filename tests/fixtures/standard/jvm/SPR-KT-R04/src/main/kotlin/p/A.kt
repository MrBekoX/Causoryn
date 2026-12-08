package p

import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/a")
class A {
    @Pos("/p1")
    fun p1(): String = ""

    @Dflt
    fun d1(): String = ""

    @Dflt(path = ["/d2"])
    fun d2(): String = ""

    @Keep(note = "x")
    fun k1(): String = ""
}
