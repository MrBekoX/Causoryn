package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@Mid("/mid")
public @interface Root {
  @AliasFor(annotation = Mid.class)
  String[] value() default {};
}
