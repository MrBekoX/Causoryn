package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/v1", "/v2")
class A {
  @GetMapping("/p", "/q") fun pq(): String = ""
}
