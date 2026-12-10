package p

import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/a")
class A {
    @ApiGet(path = ["/x"])
    fun x(): String = ""
}
