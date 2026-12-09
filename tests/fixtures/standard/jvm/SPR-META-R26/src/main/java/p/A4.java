package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a4")
public class A4 {
  @C2("/d2")
  public String h() { return ""; }
}
