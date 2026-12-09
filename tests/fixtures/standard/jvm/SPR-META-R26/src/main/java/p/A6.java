package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a6")
public class A6 {
  @C3("/u")
  public String h() { return ""; }
}
