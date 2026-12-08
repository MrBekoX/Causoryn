package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @ApiGet(value = "/one", path = "/two") public String clash() { return ""; }
}
