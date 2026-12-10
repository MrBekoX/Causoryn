package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping({"/v1", "/v2"})
public class A {
  @GetMapping({"/x", "/y"}) public String xy() { return ""; }
}
