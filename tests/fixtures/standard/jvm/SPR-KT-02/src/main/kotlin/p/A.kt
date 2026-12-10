package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping(path = ["/a"])
class A {
  @RequestMapping(value = ["/b"], method = [RequestMethod.GET, RequestMethod.POST]) fun b(): String = ""
  @GetMapping(path = ["/c"]) fun c(): String = ""
}
