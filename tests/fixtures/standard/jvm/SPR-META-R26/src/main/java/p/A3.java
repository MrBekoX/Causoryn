package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a3")
public class A3 {
  @C2("/u")
  public String h() { return ""; }
}
