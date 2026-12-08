package p
import org.springframework.stereotype.Component
import org.springframework.web.bind.annotation.*

@Component
@RequestMapping("/a")
class A {
  @GetMapping("/b") fun b(): String = ""
}
