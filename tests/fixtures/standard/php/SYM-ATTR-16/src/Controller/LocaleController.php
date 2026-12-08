<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/{_locale}/site', name: 'site_', requirements: ['_locale' => 'en|fr'], defaults: ['_locale' => 'en'], host: 'example.com', schemes: ['https'])]
final class LocaleController extends AbstractController
{
    #[Route('/about', name: 'about')]
    public function a(): Response
    {
        return new Response('a');
    }
}
