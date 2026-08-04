import base64

with open('logo.png', 'rb') as img_file:
    b64_string = base64.b64encode(img_file.read()).decode('utf-8')

with open('index.html', 'r', encoding='utf-8') as f:
    html = f.read()

html = html.replace('src="logo.png"', f'src="data:image/png;base64,{b64_string}"')

with open('index.html', 'w', encoding='utf-8') as f:
    f.write(html)
print("Logo embedded successfully.")
