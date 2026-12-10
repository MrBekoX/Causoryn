package p;
import org.springframework.stereotype.Service;
import org.springframework.web.bind.annotation.*;

@Service
public class A {
  @GetMapping("/b") public String b() { return ""; }
}
