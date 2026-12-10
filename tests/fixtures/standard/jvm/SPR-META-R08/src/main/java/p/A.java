package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @Mir("/m1") public String m1() { return ""; }
}
