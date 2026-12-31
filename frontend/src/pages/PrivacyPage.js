import { Link } from 'react-router';
import './PrivacyPage.css';

function PrivacyPage() {
    return (
        <div className="privacy-page">
            <div className="privacy-inner">

                <div className="privacy-eyebrow">Legal</div>
                <h1 className="privacy-title">Privacy Policy</h1>
                <p className="privacy-meta">
                    <strong>CertDrill</strong> · Effective date: December 20, 2026 · Last updated: December 31, 2026
                </p>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Who we are</h2>
                    <p>CertDrill is an AI-powered certification exam study platform operated by Joshua Kindy as an individual. If you have any questions about this policy, contact us at <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a>.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">What data we collect</h2>

                    <h3 className="privacy-h3">Account information</h3>
                    <p>When you sign in, authentication is handled by Microsoft Azure Active Directory B2C. Requests your browser makes to our server while you are signed in carry a sign-in token issued by Microsoft, which may include your account identifier, display name and email address. We store the identifier, your display name and when your account was created. We do not store the email address from that token, or your password — Microsoft manages credentials entirely.</p>
                    <p>We also store the name of the time zone your browser reports (for example, America/Chicago), so that the days on your profile, such as your study days and streak, follow your own local day.</p>

                    <h3 className="privacy-h3">Study activity</h3>
                    <p>We store, linked to your account: the answer option you choose for each question and whether it was correct, the confidence ratings you record, your study goals (the topic and dates), and your answer history. The answer you type before choosing an option is sent to OpenAI to be compared with the correct answer (see the table below) and we do not store it. We also store the review schedule we calculate from your answers and ratings (when each question is next due), your up or down votes on videos, and which further-learning resources you have ticked as completed.</p>
                    <p>We use this data to run your study experience: to choose which question to show you next, to show your progress, and to keep the site working. Your video votes are added to other learners' votes to rate each video, and a video with a low rating is flagged to the site administrator for replacement. The site administrator can also see recent answers, with the display name of the person who gave them, when maintaining the site.</p>

                    <h3 className="privacy-h3">Reminder notifications</h3>
                    <p>Reminders are optional and start only if you turn them on in your profile and allow notifications in your browser. When you do, we store your browser's push subscription (the address and keys your browser's push service gives us for sending you a notification), the hour of day you chose, your time zone offset, when the subscription was saved, and when a reminder was last sent. We use them to send a daily reminder that names the topic of your nearest upcoming study goal and the days left until its date; none is sent if you have no upcoming goal. Notifications are delivered through the push service your browser uses (see the table below), and the Web Push standard encrypts the message for your browser. If you turn reminders off, we delete the subscription.</p>

                    <h3 className="privacy-h3">Data stored in your browser</h3>
                    <p>This site sets no advertising cookies. It keeps the following in your browser:</p>
                    <ul className="privacy-list">
                        <li>Sign-in data (your account details and tokens), kept by the Microsoft sign-in library in local storage so you stay signed in. It is encrypted with a key held in a cookie that browsers normally remove when you close them; once that cookie is gone, the stored sign-in data is cleared the next time the site loads. It is also removed when you sign out. While you are signing in, the library keeps temporary state in session storage.</li>
                        <li>Your display settings, in local storage: theme, page scale, and whether the study sidebar is collapsed.</li>
                        <li>The domain, group and topic you last selected, in local storage, so the Study page reopens where you left off.</li>
                        <li>Whether you turned down the offer to install the app, in local storage, so it is not offered again on this browser.</li>
                        <li>Cookies or storage set by Application Insights, as described under Usage data.</li>
                    </ul>
                    <p>The site also keeps a cached copy of its own pages and files in your browser so it loads faster; it does not cache data requests to our servers.</p>

                    <h3 className="privacy-h3">Comments, flags and feedback</h3>
                    <p>If you post a comment on a question, the comment is stored with your account and shown to other signed-in users with your account number, not your name. If you submit feedback through the feedback form, the message is stored with your account and the page you were on (its path). If you flag a question, the reason you type is stored with your account and the question. When a topic you ask for is added, it is logged against your account for the administrator to review.</p>

                    <h3 className="privacy-h3">Usage records</h3>
                    <p>Each time you use an AI feature (generating a question or lab guide, or adding a topic) we store a record linked to your account with the time and how long it took, so that we can apply daily limits and track costs.</p>

                    <h3 className="privacy-h3">Free question limit</h3>
                    <p>When a daily limit on free questions applies to your account, we store which study questions we send you and on what date, to apply the limit.</p>

                    <h3 className="privacy-h3">Subscriptions and payments</h3>
                    <p>If you subscribe, Stripe and its affiliates process your payments for us. You need to give Stripe your payment details to subscribe. To provide and manage your subscription, we receive from Stripe and store, linked to your account, your Stripe customer and subscription identifiers, the identifier of the price you pay, the subscription status, when the current billing period ends and any cancellation. When you pay, Stripe also makes your name, email address, billing address and payment records available to us.</p>
                    <p>On its payment pages, Stripe collects information about your device and your activity, and may use it, and make it available to other Stripe users, to detect and block fraud.</p>

                    <h3 className="privacy-h3">Usage data</h3>
                    <p>We run Microsoft Azure Application Insights in your browser, and our server also sends it each request it handles, the calls it makes to other services, and its log output, to understand how the site is used and to find errors. It records the pages you open (including when you move between pages within the site), errors and unhandled failures in the page, and the requests the site makes (to our servers and to the sign-in service), including the address requested, how long they took and whether they failed. Each record carries technical details about your browser and device, such as browser type, operating system, and screen size, and the address of the page. The service may also record your IP address, or an approximate location derived from it. To tell visits and sessions apart, it may set cookies or store a random identifier in your browser; this identifier is not linked to your name or email address. We do not use this data for advertising.</p>
                    <p>We do not run advertising pixels.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">How we use your data</h2>
                    <ul className="privacy-list">
                        <li>To deliver and personalise the study experience, including scheduling when each question is next shown to you</li>
                        <li>To send the study reminders you ask for</li>
                        <li>To rate videos from learners' votes and to maintain the site</li>
                        <li>To track your progress and confidence over time</li>
                        <li>To generate AI-powered questions and grade your answers</li>
                        <li>To display relevant YouTube videos for further learning</li>
                        <li>To moderate comments for inappropriate content before they are posted</li>
                    </ul>
                    <p>We do not use your data for advertising, profiling, or any purpose beyond operating the platform.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Third parties we share data with</h2>
                    <p>We do not sell your data. We share limited data with the following service providers solely to operate the platform:</p>

                    <div className="privacy-table-wrap">
                        <table className="privacy-table">
                            <thead>
                                <tr>
                                    <th>Provider</th>
                                    <th>Purpose</th>
                                    <th>Data shared</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td><strong>Microsoft Azure</strong></td>
                                    <td>Authentication, database, and hosting</td>
                                    <td>Account identity, all app data at rest</td>
                                </tr>
                                <tr>
                                    <td><strong>Microsoft Azure Application Insights</strong></td>
                                    <td>Site usage and error monitoring</td>
                                    <td>Pages viewed, errors, request timings, browser and device details, a random visitor identifier, and possibly your IP address</td>
                                </tr>
                                <tr>
                                    <td><strong>Anthropic</strong></td>
                                    <td>Question generation, lab guides, topic creation and checks of questions and topics</td>
                                    <td>Topic, group and domain names, question text, answers and explanations, and the topic name you type when you create a topic. We do not send your name, email address or account identifier</td>
                                </tr>
                                <tr>
                                    <td><strong>OpenAI</strong></td>
                                    <td>Answer grading, duplicate checks and comment moderation</td>
                                    <td>For free-text answers: the answer you type, together with the correct answer, to compare their meaning. For duplicate checks: question text, answers and topic names, including the topic name you type when you create a topic. For comment moderation: the text of each comment you submit. We do not send your name, email address or account identifier. Answers to multiple-choice questions are not sent</td>
                                </tr>
                                <tr>
                                    <td><strong>Google / YouTube</strong></td>
                                    <td>Relevant video suggestions, embedded video players and site fonts</td>
                                    <td>Only keywords for the question (or the start of its text) are sent when we look up videos, with nothing about you. Videos are embedded using YouTube's privacy-enhanced mode (youtube-nocookie.com). Your browser contacts Google when a video player is shown, and on every page to load the site's fonts from Google Fonts, so Google receives your IP address and browser details; any video you play is subject to Google's privacy policy</td>
                                </tr>
                                <tr>
                                    <td><strong>Your browser's push service</strong> (for example Google, Mozilla or Apple)</td>
                                    <td>Delivering study reminders, if you turn them on</td>
                                    <td>The reminder message, encrypted for your browser, and the subscription address your browser gave us</td>
                                </tr>
                                <tr>
                                    <td><strong>Stripe</strong> and its affiliates</td>
                                    <td>Subscription payments, if you subscribe</td>
                                    <td>Your account number, the plan you choose, and your Stripe customer and subscription identifiers once you have them. Stripe collects your payment details itself</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>

                    <p>Each provider has their own privacy policy. Anthropic's policy is at <a href="https://www.anthropic.com/legal/privacy" target="_blank" rel="noopener noreferrer">anthropic.com/legal/privacy</a>. OpenAI's policy is at <a href="https://openai.com/policies/privacy-policy" target="_blank" rel="noopener noreferrer">openai.com/policies/privacy-policy</a>. Microsoft's is at <a href="https://privacy.microsoft.com" target="_blank" rel="noopener noreferrer">privacy.microsoft.com</a>. Google's is at <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">policies.google.com/privacy</a>.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Data retention</h2>
                    <p>Your study data is retained for as long as your account is active. If you would like your data deleted, email <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a> and we will remove it within 30 days.</p>
                    <p>Records linked to your account that are kept for the free question limit and for subscriptions are stored for as long as your account exists.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Your rights</h2>
                    <p>Regardless of where you are located, you can:</p>
                    <ul className="privacy-list">
                        <li><strong>Access</strong> the data we hold about you</li>
                        <li><strong>Correct</strong> inaccurate data</li>
                        <li><strong>Request deletion</strong> of your data</li>
                        <li><strong>Request a copy</strong> of your data in a portable format</li>
                    </ul>
                    <p>To exercise any of these rights, email <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a>.</p>
                    <p><strong>EU / UK users (GDPR):</strong> Our legal basis for processing your data is contractual necessity — we need it to provide the service you signed up for. You also have the right to lodge a complaint with your local data protection authority.</p>
                    <p><strong>California users (CCPA):</strong> We do not sell personal information. You have the right to know what data we collect and to request its deletion.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Security</h2>
                    <p>Your data is stored on Microsoft Azure infrastructure and protected by industry-standard security practices including encryption at rest and in transit. Authentication tokens are issued by Microsoft and are never stored on our servers; your browser keeps a copy so you stay signed in (see Data stored in your browser).</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Children</h2>
                    <p>CertDrill is an educational platform open to users of all ages. If you are under 13, please ensure a parent or guardian has reviewed this privacy policy and consents to your use of the platform. We do not knowingly collect any data beyond what is described in this policy, and no data is used for advertising or sold. We share data only with the service providers listed above, to operate the platform.</p>
                    <p>If you are a parent or guardian with concerns about your child's account, contact us at <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a> and we will address them promptly.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Changes to this policy</h2>
                    <p>If we make material changes, we will update the "Last updated" date at the top of this page. Continued use of the platform after changes constitutes acceptance of the updated policy.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Contact</h2>
                    <p><strong>Joshua Kindy</strong><br /><a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a></p>
                </section>

                <div className="privacy-back">
                    <Link to="/" className="privacy-back-link">← Back to home</Link>
                </div>

            </div>
        </div>
    );
}

export default PrivacyPage;
