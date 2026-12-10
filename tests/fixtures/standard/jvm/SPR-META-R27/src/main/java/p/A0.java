package p;
import org.springframework.web.bind.annotation.*;

@RestController
@Base("/c0")
public class A0 {
  @Verb(method = RequestMethod.GET)
  public String h() { return ""; }
}
