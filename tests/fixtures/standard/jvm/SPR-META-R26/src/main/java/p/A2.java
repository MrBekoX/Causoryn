package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a2")
public class A2 {
  @C2
  public String h() { return ""; }
}
